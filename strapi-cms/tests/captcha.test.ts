// The captcha's challenges (utils/captcha.ts) keep nothing in the engine until they are answered: a challenge's id carries the time it runs
// out and marks, made with the engine's own key, that the engine gave it out and of its answer. Only the answered ones are held, each until it
// runs out, so that it is answered once. Run against the module itself, with time set by hand; loaded again, it is another engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { issueCaptcha, verifyCaptcha, answeredCount } from '../src/utils/captcha';

const answer = (q: string) => q.split(' = ')[0].split(' + ').map(Number).reduce((a, b) => a + b, 0);
const anotherEngine = () => {
  const p = require.resolve('../src/utils/captcha');
  delete require.cache[p];
  const other = require('../src/utils/captcha');
  delete require.cache[p];
  return other as typeof import('../src/utils/captcha');
};

test('a challenge is answered once, rightly, within its five minutes', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const c = issueCaptcha();
  assert.equal(verifyCaptcha(c.id, answer(c.question) + 1), false, 'a wrong answer');
  assert.equal(verifyCaptcha(c.id, answer(c.question)), false, 'the right answer after a wrong one: a challenge is answered once');
  const d = issueCaptcha();
  assert.equal(verifyCaptcha(d.id, String(answer(d.question))), true);
  assert.equal(verifyCaptcha(d.id, answer(d.question)), false, 'a second time');
  const spaced = issueCaptcha();
  assert.equal(verifyCaptcha(spaced.id, ' ' + answer(spaced.question) + ' '), true, 'the digits with spaces around them, as a form may send them');
  const e = issueCaptcha();
  t.mock.timers.tick(5 * 60 * 1000 - 1);
  assert.equal(verifyCaptcha(e.id, answer(e.question)), true, 'within its five minutes');
  const f = issueCaptcha();
  t.mock.timers.tick(5 * 60 * 1000 + 1);
  assert.equal(verifyCaptcha(f.id, answer(f.question)), false, 'after five minutes');
});

test('however many challenges are asked for, they take no memory and push out none: the first is answered after 150,000 more', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60 * 60 * 1000 });
  const before = answeredCount();
  const first = issueCaptcha();
  for (let i = 0; i < 150_000; i++) issueCaptcha();
  assert.equal(answeredCount(), before, 'a challenge asked for and not answered is held');
  assert.equal(verifyCaptcha(first.id, answer(first.question)), true, 'the first challenge was pushed out');
});

test('a challenge this engine did not give out is refused, whatever its answer, and kept nowhere', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 60 * 60 * 1000 });
  const before = answeredCount();
  const real = issueCaptcha();
  const [exp, nonce, given, proof] = real.id.split('.');
  const hex = (n: number) => crypto.randomBytes(n).toString('hex').slice(0, n);
  const other = anotherEngine().issueCaptcha();
  const made = [
    [exp, hex(18), hex(32), hex(32)].join('.'), // made up in the right shape
    [(parseInt(exp, 36) + 60_000).toString(36), nonce, given, proof].join('.'), // its time moved on
    [exp, hex(18), given, proof].join('.'), // another random part
    [exp, nonce, hex(32), proof].join('.'), // another mark
    other.id, // given out by another engine
    real.id.toUpperCase(), real.id + '.', ' ' + real.id, real.id.replace(/\./g, ':'), crypto.randomBytes(9).toString('hex'), '', 'x'.repeat(100_000),
  ];
  for (const id of made) for (let a = 2; a <= 18; a++) assert.equal(verifyCaptcha(id, a), false, id.slice(0, 80) + ' with ' + a);
  assert.equal(verifyCaptcha(other.id, answer(other.question)), false, 'another engine\'s challenge with its right answer');
  for (const id of [undefined, null, 7, { id: real.id }, [real.id]]) assert.equal(verifyCaptcha(id, answer(real.question)), false, JSON.stringify(id));
  assert.equal(answeredCount(), before, 'a challenge that is not this engine\'s was held');
  assert.equal(verifyCaptcha(real.id, answer(real.question)), true, 'the real one is still there to be answered');
});

test('an answer is one or two digits, a number from 2 to 18, the sums asked for: anything else is refused, and uses the challenge up', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3 * 60 * 60 * 1000 });
  // each is refused whatever the sum is: '1e1' and '0xa' are numbers (10) in other spellings, '010' has three digits
  const bad = ['', ' ', 'abc', '7.5', '10.0', '1e1', '0xa', '010', '+10', '-7', '0', '1', '19', '99', '1e400', 'Infinity', 'NaN', 10.5, -10, NaN, null, undefined, [], {}, ['10'], true];
  for (let round = 0; round < 20; round++) for (const b of bad) {
    const c = issueCaptcha();
    assert.equal(verifyCaptcha(c.id, b), false, JSON.stringify(b) + ' to ' + c.question);
    assert.equal(verifyCaptcha(c.id, answer(c.question)), false, 'the challenge answered with ' + JSON.stringify(b) + ' was answered again');
  }
});

test('the answered challenges are dropped once they have run out, at the next answer a minute after the last drop, and not before', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 5 * 60 * 60 * 1000 });
  const fresh = () => { const c = issueCaptcha(); return () => verifyCaptcha(c.id, answer(c.question)); };
  fresh()(); // a drop: more than a minute since the last; everything answered before has run out
  assert.equal(answeredCount(), 1, 'the challenges answered in the other tests, all run out, are still held');
  t.mock.timers.tick(5 * 60 * 1000 - 10 * 1000); // ten seconds before the first runs out
  fresh()(); // a drop, which keeps the first
  assert.equal(answeredCount(), 2);
  t.mock.timers.tick(20 * 1000); // the first ran out ten seconds ago; the last drop was twenty seconds ago
  fresh()();
  assert.equal(answeredCount(), 3, 'no drop within a minute of the last: the first is still held');
  t.mock.timers.tick(41 * 1000); // a minute and a second after the last drop
  fresh()();
  assert.equal(answeredCount(), 3, 'the first is dropped; the other three are within their five minutes');
  for (let i = 0; i < 50; i++) fresh()();
  t.mock.timers.tick(6 * 60 * 1000); // all of them have run out
  fresh()();
  assert.equal(answeredCount(), 1, 'only the new one is left');
});
