// The public routes with a limit of their own (api/ab-event 120 a minute, api/search-stat 30, api/assist 20) count a client by the key
// utils/client-address.ts gives (countKey): the address the connection came from or, with TRUST_PROXY set, the X-Forwarded-For entry the
// operator's proxy added; an IPv6 address by its /64. Run against the controllers themselves, with requests made by hand that each route
// answers before it reads or writes anything; nothing here reaches a network, a database or Strapi.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import abEventController from '../src/api/ab-event/controllers/ab-event';
import searchStatController from '../src/api/search-stat/controllers/search-stat';
import assist from '../src/api/assist/controllers/assist';

const strapi: any = { contentType: (uid: string) => ({ uid, kind: 'collectionType', attributes: {} }) };
const abEvent: any = (abEventController as any)({ strapi });
const searchStat: any = (searchStatController as any)({ strapi });

async function withProxy<T>(value: string | undefined, fn: () => Promise<T> | T): Promise<T> {
  const before = process.env.TRUST_PROXY;
  if (value === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = value;
  try { return await fn(); } finally { if (before === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = before; }
}
/** a request from `peer` that carries `forwarded` as X-Forwarded-For, with a body each route refuses before it touches anything */
function ctxOf(peer: string, forwarded?: string): any {
  const headers: Record<string, string> = forwarded === undefined ? {} : { 'x-forwarded-for': forwarded };
  return { request: { ip: peer, socket: { remoteAddress: peer }, headers, header: headers, body: {} }, state: { tenantUnknown: true }, query: {}, status: 200, body: undefined };
}

// each route's limit, and what it answers to a request it lets through (refused for a reason of its own, before it reads anything)
const ROUTES: [string, number, number, (ctx: any) => Promise<unknown>][] = [
  ['api/ab-event', 120, 400, (ctx) => abEvent.create(ctx)],
  ['api/search-stat', 30, 404, (ctx) => searchStat.log(ctx)],
  ['api/assist (ask)', 20, 400, (ctx) => assist.ask(ctx)],
];

/** the statuses of `count` requests to `call`, the n-th made by `ctxFor(n)` */
async function statuses(call: (ctx: any) => Promise<unknown>, count: number, ctxFor: (n: number) => any): Promise<number[]> {
  const out: number[] = [];
  for (let n = 1; n <= count; n++) { const ctx = ctxFor(n); await call(ctx); out.push(ctx.status); }
  return out;
}

for (const [name, limit, through, call] of ROUTES) {
  test(`${name} counts an IPv6 client behind the proxy by its /64, and another /64 by its own`, async () => {
    await withProxy('true', async () => {
      const block = (name.length % 7) + 10; // a /64 of this test's own, so that the routes' counts do not meet
      const seen = await statuses(call, limit + 2, (n) => ctxOf('10.0.0.5', `198.51.100.${n % 250}, 2001:db8:${block}:1::${n.toString(16)}`));
      assert.deepEqual(seen, [...Array(limit).fill(through), 429, 429], `${limit + 2} requests from as many addresses of one /64`);
      const next = ctxOf('10.0.0.5', `2001:db8:${block}:2::1`);
      await call(next);
      assert.equal(next.status, through, 'the next /64 has a count of its own');
    });
  });

  test(`${name} counts a client behind the proxy by the entry the proxy added, never one the caller wrote`, async () => {
    await withProxy('true', async () => {
      const client = `203.0.113.${(name.length % 50) + 100}`;
      const seen = await statuses(call, limit + 2, (n) => ctxOf('10.0.0.5', `192.0.2.${n % 250}, ${client}`));
      assert.deepEqual(seen, [...Array(limit).fill(through), 429, 429], 'another address of the caller\'s own before the proxy\'s at each request');
    });
  });
}
