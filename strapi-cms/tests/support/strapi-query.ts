// A query string as Strapi parses it: its own strapi::query middleware over the qs it ships with, with the options it sets (strictNullHandling,
// arrayLimit 100, depth 20) and qs's own parameter limit of 1,000. What the routes read of `ctx.query` is what this returns, so a test that
// wants to know what a route makes of `?tenant[]=a` or of a very long query asks here and not a parser of its own.
//
// Nothing in this file is a stand-in for the engine: the middleware installs a getter on the Koa application's request, and the getter is
// called here with the query string, as Koa calls it for a request.
// by its file: the package's export map does not list it, and it is the file Strapi itself loads for 'strapi::query'
const { query: installQueryParser } = require(require('node:path').join(require('node:path').dirname(require.resolve('@strapi/core')), 'middlewares', 'query.js'));

export function parseAsStrapi(querystring: string, config: Record<string, unknown> = {}): any {
  const app: any = { request: {} };
  installQueryParser(config, { strapi: { server: { app } } });
  const get = Object.getOwnPropertyDescriptor(app.request, 'query')!.get!;
  return get.call({ querystring });
}

/** `n` parameters that mean nothing, as one query string: `p0=&p1=&…` */
export const padding = (n: number): string => Array.from({ length: n }, (_, i) => `p${i}=`).join('&');
