/**
 * Whether this start of Strapi writes the demo content (the demo pack, where an edition has one: src/index.ts). The demo seed fills whatever it finds empty (tags and
 * addresses on articles, pictures on galleries, analytics ids on a workspace), so on a site with real content it would change
 * that content. It runs by itself only into a fresh database, and never by itself in production. WEBX_SEED_DEMO decides
 * otherwise: 1 (or true) writes it whatever the database holds, 0 (or false) never.
 */

/** The database's own note of the demo seed: 'started' until one has run to its end, then 'done'; null where there was none. */
export type DemoSeedState = 'started' | 'done' | null;

export function demoSeedDecision(o: {
  /** WEBX_SEED_DEMO, as set */
  setting: string | undefined;
  /** NODE_ENV */
  nodeEnv: string | undefined;
  state: DemoSeedState;
  /** no workspace and no admin account yet: Strapi has not run on this database before */
  fresh: boolean;
}): { seed: boolean; why: string } {
  const setting = String(o.setting ?? '').trim().toLowerCase();
  if (setting === '1' || setting === 'true') return { seed: true, why: 'WEBX_SEED_DEMO asks for it' };
  if (setting === '0' || setting === 'false') return { seed: false, why: 'WEBX_SEED_DEMO turns it off' };
  // a misspelt value must not write to a database
  if (setting) return { seed: false, why: `WEBX_SEED_DEMO is "${o.setting}": it takes 1 or 0` };
  if (o.nodeEnv === 'production') return { seed: false, why: 'this is production and WEBX_SEED_DEMO is not set' };
  if (o.state === 'done') return { seed: false, why: 'this database already had it' };
  // the first start was stopped or failed part way
  if (o.state === 'started') return { seed: true, why: 'the last one on this database did not finish' };
  if (o.fresh) return { seed: true, why: 'the database is fresh' };
  return { seed: false, why: 'the database is not fresh (WEBX_SEED_DEMO=1 writes it all the same)' };
}
