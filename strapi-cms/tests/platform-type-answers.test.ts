// Every content type of this engine has an answer: it is a workspace's content (the hook's SCOPED set, src/index.ts), or it is one of the
// platform's own record types (src/utils/platform-types.ts), and a type that is neither fails here, as a route nobody answered for fails
// tests/admin-route-answers.test.ts. The answers are checked against what the types are: the schemas on disk say whether a type has a
// workspace in it and whether it holds a secret, and the table has to say the same.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SCOPED } from '../src/index';
import { PLATFORM_TYPES, ownRows } from '../src/utils/platform-types';

const API = path.resolve(__dirname, '..', 'src', 'api');
type Schema = { attributes: Record<string, { type?: string; private?: boolean; relation?: string; target?: string }> };

/** every content type the engine's own api folder defines, by uid, with its schema */
function typesOnDisk(): Map<string, Schema> {
  const out = new Map<string, Schema>();
  for (const api of fs.readdirSync(API)) {
    const dir = path.join(API, api, 'content-types');
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name, 'schema.json');
      if (fs.existsSync(file)) out.set(`api::${api}.${name}`, JSON.parse(fs.readFileSync(file, 'utf8')));
    }
  }
  return out;
}
const TYPES = typesOnDisk();

test('the engine has content types to answer for (the scan finds them)', () => {
  assert.ok(TYPES.size > 40, `${TYPES.size} content types found`);
  assert.ok(TYPES.has('api::article.article') && TYPES.has('api::tenant.tenant'));
});

test('every content type is a workspace\'s content or one of the platform\'s own record types, and not both', () => {
  const unanswered = [...TYPES.keys()].filter((uid) => !SCOPED.has(uid) && !PLATFORM_TYPES[uid]);
  assert.deepEqual(unanswered, [], 'content types nobody has answered for: add each to SCOPED (it holds a workspace\'s content) or to PLATFORM_TYPES (it is the platform\'s record)');
  const both = Object.keys(PLATFORM_TYPES).filter((uid) => SCOPED.has(uid));
  assert.deepEqual(both, [], 'a type that is scoped to a workspace is not a platform record');
});

test('every answer is about a type the engine has, and the list of the scoped types has no type the engine lacks either', () => {
  assert.deepEqual(Object.keys(PLATFORM_TYPES).filter((uid) => !TYPES.has(uid)), []);
  assert.deepEqual([...SCOPED].filter((uid) => !TYPES.has(uid)), []);
});

test('what a type says of its workspace is what its schema has: a `tenantKey` string, the workspaces\' own `key`, or nothing', () => {
  for (const [uid, answer] of Object.entries(PLATFORM_TYPES)) {
    const attrs = TYPES.get(uid)!.attributes;
    const hasKey = attrs.tenantKey?.type === 'string';
    const relation = Object.values(attrs).some((a) => a.type === 'relation' && a.target === 'api::tenant.tenant');
    assert.equal(relation, false, `${uid} has a relation to a workspace: a type that carries one belongs in SCOPED, which scopes it`);
    if (answer.workspace === 'tenantKey') assert.equal(hasKey, true, `${uid} says its rows carry a tenantKey`);
    else assert.equal(hasKey, false, `${uid} has a tenantKey that its answer does not name`);
    if (answer.workspace === 'key') {
      assert.equal(uid, 'api::tenant.tenant', 'only the workspaces\' own records are the workspace itself');
      assert.equal(attrs.key?.type, 'uid');
    }
  }
});

test('a type that holds a secret, one person\'s own words, or rows that no workspace holds is withheld: nothing of it is read from a person\'s session', () => {
  for (const [uid, answer] of Object.entries(PLATFORM_TYPES)) {
    const attrs = TYPES.get(uid)!.attributes;
    const holdsSecret = Object.values(attrs).some((a) => a.private === true);
    const personal = 'ownerEmail' in attrs;
    const noWorkspace = answer.workspace === 'none';
    assert.equal(answer.withheld, holdsSecret || personal || noWorkspace, `${uid}: withheld is ${answer.withheld}; its schema says secret ${holdsSecret}, personal ${personal}, no workspace ${noWorkspace}`);
  }
});

test('the rows a person\'s session may read are the workspace\'s own, by the field the type names it with', () => {
  assert.deepEqual(ownRows('api::field-policy.field-policy', 'acme'), { tenantKey: 'acme' });
  assert.deepEqual(ownRows('api::audit-log.audit-log', 'acme'), { tenantKey: 'acme' });
  assert.deepEqual(ownRows('api::doc-embedding.doc-embedding', 'acme'), { tenantKey: 'acme' });
  // nothing of a withheld type, and nothing of a type that has no answer
  for (const [uid, answer] of Object.entries(PLATFORM_TYPES)) if (answer.withheld) assert.equal(ownRows(uid, 'acme'), null, uid);
  assert.equal(ownRows('api::something-new.something-new', 'acme'), null);
});

test('every answer says who writes the rows and what they are', () => {
  const WRITERS = new Set(['studio', 'control', 'engine', 'public', 'internal']);
  for (const [uid, answer] of Object.entries(PLATFORM_TYPES)) {
    assert.ok(answer.writtenBy.length > 0, `${uid}: who writes it`);
    for (const w of answer.writtenBy) assert.ok(WRITERS.has(w), `${uid}: ${w} is a writer this table knows`);
    assert.ok(answer.note.length > 20, `${uid}: what the rows are, and why the answer is the one it is`);
  }
});

test('a type a visitor writes is one the public role may create, by a controller that makes the row', () => {
  const setup = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'setup.ts'), 'utf8');
  for (const [uid, answer] of Object.entries(PLATFORM_TYPES)) {
    if (!answer.writtenBy.includes('public')) continue;
    assert.ok(setup.includes(`"${uid}": ["create"]`), `${uid}: the public role may create it`);
    const name = uid.split('.')[1];
    assert.match(fs.readFileSync(path.join(API, name, 'controllers', `${name}.ts`), 'utf8'), /\.create\(/, `${uid}: a controller makes the row`);
  }
  // and no other type of the table is one the public role may create
  for (const [uid, answer] of Object.entries(PLATFORM_TYPES)) {
    if (answer.writtenBy.includes('public')) continue;
    assert.ok(!setup.includes(`"${uid}": ["create"]`), `${uid}: the public role may create it, and its answer does not say a visitor writes it`);
  }
});
