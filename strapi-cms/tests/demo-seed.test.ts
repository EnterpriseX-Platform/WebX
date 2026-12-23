// When a start of Strapi writes the demo content (src/utils/demo-seed.ts). It fills whatever it finds empty, so a database with
// real content must not get it by itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { demoSeedDecision, type DemoSeedState } from '../src/utils/demo-seed';

const seeds = (o: { setting?: string; nodeEnv?: string; state?: DemoSeedState; fresh?: boolean }) =>
  demoSeedDecision({ setting: o.setting, nodeEnv: o.nodeEnv, state: o.state ?? null, fresh: o.fresh ?? false }).seed;

test('a fresh database gets it outside production', () => {
  assert.equal(seeds({ fresh: true }), true);
  assert.equal(seeds({ fresh: true, nodeEnv: 'development' }), true);
  assert.equal(seeds({ fresh: true, nodeEnv: 'test' }), true);
});

test('production gets it only when asked', () => {
  assert.equal(seeds({ fresh: true, nodeEnv: 'production' }), false);
  assert.equal(seeds({ fresh: true, nodeEnv: 'production', state: 'started' }), false);
  assert.equal(seeds({ nodeEnv: 'production', setting: '1' }), true);
  assert.equal(seeds({ fresh: true, nodeEnv: 'production', setting: 'true' }), true);
});

test('a database that is not fresh is left alone: one that has no note of the seed, or one already seeded', () => {
  assert.equal(seeds({}), false);
  assert.equal(seeds({ state: 'done' }), false);
  assert.equal(seeds({ state: 'done', fresh: true }), false);
});

test('a seed that did not finish is finished at the next start', () => {
  assert.equal(seeds({ state: 'started' }), true);
});

test('WEBX_SEED_DEMO overrules the database both ways', () => {
  assert.equal(seeds({ setting: '1', state: 'done' }), true);
  assert.equal(seeds({ setting: ' TRUE ' }), true);
  assert.equal(seeds({ setting: '0', fresh: true }), false);
  assert.equal(seeds({ setting: 'false', state: 'started' }), false);
});

test('an empty value is no setting, and a misspelt one writes nothing', () => {
  assert.equal(seeds({ setting: '', fresh: true }), true);
  assert.equal(seeds({ setting: 'ture', fresh: true }), false);
  assert.match(demoSeedDecision({ setting: 'ture', nodeEnv: undefined, state: null, fresh: true }).why, /ture/);
});
