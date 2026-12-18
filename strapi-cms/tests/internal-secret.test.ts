// The shared secret of the internal routes (X-Internal-Secret = WEBX_INTERNAL_SECRET): who has it, and how it is compared.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hasInternalSecret } from '../src/utils/internal-secret';
import adminMfa from '../src/middlewares/admin-mfa';

const SECRET = 'a-long-internal-secret-value';
const ctxWith = (header: unknown) => ({ request: { header: { 'x-internal-secret': header } } });
const was = process.env.WEBX_INTERNAL_SECRET;
beforeEach(() => { process.env.WEBX_INTERNAL_SECRET = SECRET; });
afterEach(() => { if (was === undefined) delete process.env.WEBX_INTERNAL_SECRET; else process.env.WEBX_INTERNAL_SECRET = was; });

test('the secret that is set is the one that is had, and nothing else is', () => {
  assert.equal(hasInternalSecret(ctxWith(SECRET)), true);
  for (const wrong of [SECRET.slice(0, -1), SECRET + 'x', SECRET.slice(0, -1) + 'E', '', 'x'.repeat(5000), undefined, null, 5, [SECRET], { toString: () => SECRET }]) {
    assert.equal(hasInternalSecret(ctxWith(wrong)), false, String(JSON.stringify(wrong)));
  }
  assert.equal(hasInternalSecret({}), false);
  assert.equal(hasInternalSecret({ request: {} }), false);
  assert.equal(hasInternalSecret(undefined), false);
});

test('with no secret set nobody has it, a request that sends an empty one included', () => {
  delete process.env.WEBX_INTERNAL_SECRET;
  assert.equal(hasInternalSecret(ctxWith('')), false);
  assert.equal(hasInternalSecret(ctxWith(undefined)), false);
  process.env.WEBX_INTERNAL_SECRET = '';
  assert.equal(hasInternalSecret(ctxWith('')), false);
});

test('no route or middleware of the engine compares the header with the secret in a way that shows how much of a guess was right', () => {
  const root = path.join(__dirname, '..', 'src');
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else if (/\.ts$/.test(e.name) && /x-internal-secret['"]\]?\s*[!=]==/.test(fs.readFileSync(f, 'utf8'))) offenders.push(path.relative(root, f).split(path.sep).join('/'));
    }
  };
  walk(root);
  assert.deepEqual(offenders, [], 'these compare the shared secret with a plain operator: use hasInternalSecret');
});

test('no file of the engine compares a secret byte for byte or by length itself: the one comparison is sameSecret, which hashes both sides', () => {
  const root = path.join(__dirname, '..', 'src');
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else if (/\.ts$/.test(e.name) && /timingSafeEqual/.test(fs.readFileSync(f, 'utf8'))) offenders.push(path.relative(root, f).split(path.sep).join('/'));
    }
  };
  walk(root);
  assert.deepEqual(offenders, ['utils/governed-audit.ts'], 'timingSafeEqual is used in sameSecret and nowhere else: a comparison that tests the lengths first shows the secret\'s');
  // and the gate that sees every request of the admin panel asks hasInternalSecret, as the internal routes do
  const gate = fs.readFileSync(path.join(root, 'middlewares', 'admin-mfa.ts'), 'utf8');
  assert.match(gate, /hasInternalSecret\(ctx\)/);
  assert.ok(!/x-internal-secret/.test(gate.replace(/\/\*[\s\S]*?\*\//, '').replace(/\/\/.*$/gm, '')), 'and reads no header of the secret itself');
});

test("the MFA gate lets the internal secret through and no other: a longer or shorter one, a repeated header, none", async () => {
  const gate: any = (adminMfa as any)({}, {});
  const run = async (header: unknown, path = '/admin/login') => {
    let passed = false;
    const ctx: any = {
      path, method: 'POST', headers: { 'x-internal-secret': header }, request: { header: { 'x-internal-secret': header } },
      cookies: { get: () => undefined }, redirect() {}, status: 200, body: undefined,
    };
    await gate(ctx, async () => { passed = true; });
    return { passed, status: ctx.status };
  };
  assert.deepEqual(await run(SECRET), { passed: true, status: 200 });
  for (const wrong of [SECRET.slice(0, -1), SECRET + 'x', SECRET.slice(0, -1) + 'E', '', 'x'.repeat(5000), undefined, [SECRET], 5]) {
    assert.deepEqual(await run(wrong), { passed: false, status: 401 }, String(JSON.stringify(wrong)));
  }
  // a path the gate leaves open needs none
  assert.deepEqual(await run(undefined, '/api/articles'), { passed: true, status: 200 });
  // with no secret set, an empty header is no secret either
  delete process.env.WEBX_INTERNAL_SECRET;
  assert.deepEqual(await run(''), { passed: false, status: 401 });
});
